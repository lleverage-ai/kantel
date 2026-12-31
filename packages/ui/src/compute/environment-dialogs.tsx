// The dialogs of the Environments pages' own: a form's frame, New environment and Edit details, and Delete.

import { type ReactNode, useState } from "react";
import { Button } from "../primitives/button.tsx";
import { TextField } from "../primitives/controls.tsx";
import { Dialog } from "../primitives/dialog.tsx";
import { plural } from "../primitives/format.ts";
import type { Environment } from "./compute-model.ts";
import { ConfirmDelete } from "./confirm-dialog.tsx";
import { useDialogChange } from "./dialog-change.ts";

/** A form in a dialog, which closes once its change is made and otherwise stays with why it couldn't be. */
export function FormDialog({
	title,
	submitLabel,
	disabled,
	what,
	of,
	lead,
	children,
	onClose,
	onSubmit,
}: {
	title: string;
	submitLabel: string;
	disabled?: boolean;
	/** The change, naming what it's about, after "Kantel couldn't": "save GITHUB_TOKEN". */
	what: string;
	/** The record it changes, where that can change its name (`useDialogChange`). */
	of?: string | undefined;
	/** What it does, over the fields. */
	lead?: ReactNode;
	/** The fields. */
	children: ReactNode;
	onClose: () => void;
	/** Makes the change, or undefined where a field is wrong. */
	onSubmit: () => Promise<void> | undefined;
}) {
	const { busy, failure, close, make } = useDialogChange({ onClose, what, of });
	return (
		<Dialog
			open
			title={title}
			onClose={close}
			onSubmit={() => make(onSubmit)}
			actions={
				<>
					<Button onClick={close}>Cancel</Button>
					<Button type="submit" variant="primary" busy={busy} disabled={disabled}>
						{submitLabel}
					</Button>
				</>
			}
		>
			{lead}
			<div className="flex w-(--kt-card-width) max-w-full flex-col gap-4 pt-2">{children}</div>
			{failure === undefined ? null : <p className="kt-dialog-error">{failure}</p>}
		</Dialog>
	);
}

/** New environment and Edit details: a name and a description. */
export function DetailsDialog({
	title,
	submitLabel,
	environment,
	onClose,
	onSave,
}: {
	title: string;
	submitLabel: string;
	environment?: Environment;
	onClose: () => void;
	onSave: (input: { name: string; description: string }) => Promise<void>;
}) {
	const [name, setName] = useState(environment?.name ?? "");
	const [description, setDescription] = useState(environment?.description ?? "");
	const nameError =
		name === "" || /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name)
			? undefined
			: "Use lowercase letters, digits and dashes.";
	return (
		<FormDialog
			title={title}
			submitLabel={submitLabel}
			disabled={name === "" || nameError !== undefined}
			what={`save the environment ${environment?.name ?? name}`}
			of={environment?.id}
			onClose={onClose}
			onSubmit={() =>
				name === "" || nameError !== undefined ? undefined : onSave({ name, description: description.trim() })
			}
		>
			<TextField
				label="Name"
				hint="Lowercase letters, digits and dashes. kantel new --env takes it."
				value={name}
				onChange={(event) => setName(event.currentTarget.value)}
				placeholder="backend-dev"
				mono
				spellCheck={false}
				{...(nameError === undefined ? {} : { error: nameError })}
			/>
			<TextField
				label="Description"
				hint="Optional. What it's for."
				value={description}
				onChange={(event) => setDescription(event.currentTarget.value)}
				placeholder="The API and its workers"
			/>
		</FormDialog>
	);
}

export function DeleteEnvironmentDialog({
	env,
	onClose,
	onDelete,
}: {
	env: Environment;
	onClose: () => void;
	onDelete: () => Promise<void>;
}) {
	return (
		<ConfirmDelete name={env.name} title="Delete this environment?" onClose={onClose} onConfirm={onDelete}>
			<p>
				<strong>{env.name}</strong> and its values go for good.{" "}
				{env.sandboxCount === 0
					? "No sandbox uses it."
					: `It comes off the ${plural(env.sandboxCount, "sandbox", "sandboxes")} using it: its variables and grants go and its protected variables stop working. Files and repositories it gave them stay.`}
			</p>
		</ConfirmDelete>
	);
}
