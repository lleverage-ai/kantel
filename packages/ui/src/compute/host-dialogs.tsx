// The dialogs over one host: its saved snapshot limit, and asking before it is updated or removed.

import { type ReactNode, useState } from "react";
import { Button } from "../primitives/button.tsx";
import { TextField } from "../primitives/controls.tsx";
import { Dialog } from "../primitives/dialog.tsx";
import { type Host, messageOf } from "./compute-model.ts";

/** A dialog's one change: it closes once that is made, and otherwise stays with why it couldn't be. */
function useDialogChange(onClose: () => void, otherwise: string) {
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<string>();
	const close = () => {
		setFailure(undefined);
		onClose();
	};
	const make = (change: Promise<void>) => {
		setBusy(true);
		change.then(
			() => {
				setBusy(false);
				close();
			},
			(caught: unknown) => {
				setBusy(false);
				setFailure(messageOf(caught, otherwise));
			},
		);
	};
	return { busy, failure, setFailure, close, make };
}

/**
 * A limit's bytes as GB to edit, unrounded, so that reading it back (`limitBytes`) gives the same bytes: the shortest
 * decimal that does, never in exponent form.
 */
export function limitText(bytes: number): string {
	const gb = bytes / 1024 ** 3;
	for (let places = 0; places <= 12; places += 1) {
		const text = gb.toFixed(places);
		if (limitBytes(text) === bytes) return text;
	}
	return gb.toFixed(12);
}

/** The bytes a limit in GB as typed is: a whole or decimal number of GB. Undefined when it isn't one. */
export function limitBytes(text: string): number | undefined {
	const trimmed = text.trim();
	if (!/^\d+(\.\d+)?$/.test(trimmed)) return undefined;
	const bytes = Math.round(Number(trimmed) * 1024 ** 3);
	return bytes > 0 ? bytes : undefined;
}

/** Saved snapshot limit: how many GB of saved snapshots each account may keep on the host, or none. */
export function SnapshotLimitDialog({
	host,
	onClose,
	onSet,
}: {
	host: Host | undefined;
	onClose: () => void;
	onSet: (host: Host, bytes: number | null) => Promise<void>;
}) {
	const [text, setText] = useState<string>();
	const { busy, failure, setFailure, close, make } = useDialogChange(() => {
		setText(undefined);
		onClose();
	}, "Kantel couldn't set the limit. Try again.");
	const shown = text ?? (host?.savedSnapshotLimitBytes === undefined ? "" : limitText(host.savedSnapshotLimitBytes));
	const set = (bytes: number | null) => {
		if (host !== undefined) make(onSet(host, bytes));
	};
	const submit = () => {
		// Unchanged: the limit it has, byte for byte.
		const bytes =
			text === undefined && host?.savedSnapshotLimitBytes !== undefined
				? host.savedSnapshotLimitBytes
				: limitBytes(shown);
		if (bytes === undefined) {
			setFailure("Enter a number of GB, such as 50.");
			return;
		}
		set(bytes);
	};
	return (
		<Dialog
			open={host !== undefined}
			title="Saved snapshot limit"
			onClose={close}
			onSubmit={submit}
			actions={
				<>
					{host?.savedSnapshotLimitBytes === undefined ? null : (
						<Button busy={busy} onClick={() => set(null)}>
							Remove limit
						</Button>
					)}
					<Button onClick={close}>Cancel</Button>
					<Button type="submit" variant="primary" busy={busy} disabled={shown.trim() === ""}>
						Set limit
					</Button>
				</>
			}
		>
			<p>
				How much each account may keep in saved snapshots on <strong>{host?.name}</strong>. Saving past it is refused,
				with what the account has saved here. Snapshots already saved stay.
			</p>
			<div className="pt-2">
				<TextField
					label="Limit per account (GB)"
					value={shown}
					onChange={(event) => setText(event.currentTarget.value)}
					placeholder="50"
					inputMode="decimal"
				/>
			</div>
			{failure === undefined ? null : <p className="kt-dialog-error">{failure}</p>}
		</Dialog>
	);
}

/** Asks before a change to a host, `children` saying what it does. */
function ConfirmHostDialog({
	host,
	title,
	action,
	variant,
	otherwise,
	onClose,
	onConfirm,
	children,
}: {
	host: Host | undefined;
	title: string;
	/** What the button that makes the change says. */
	action: string;
	variant: "primary" | "danger";
	/** What is said when the change fails without a reason. */
	otherwise: string;
	onClose: () => void;
	onConfirm: (host: Host) => Promise<void>;
	children: ReactNode;
}) {
	const { busy, failure, close, make } = useDialogChange(onClose, otherwise);
	return (
		<Dialog
			open={host !== undefined}
			title={title}
			onClose={close}
			actions={
				<>
					<Button onClick={close}>Cancel</Button>
					<Button
						variant={variant}
						busy={busy}
						onClick={() => {
							if (host !== undefined) make(onConfirm(host));
						}}
					>
						{action}
					</Button>
				</>
			}
		>
			<p>{children}</p>
			{failure === undefined ? null : <p className="kt-dialog-error">{failure}</p>}
		</Dialog>
	);
}

type ConfirmProps = {
	host: Host | undefined;
	onClose: () => void;
	onConfirm: (host: Host) => Promise<void>;
};

export const UpdateDialog = (props: ConfirmProps) => (
	<ConfirmHostDialog
		{...props}
		title="Update this host?"
		action="Update"
		variant="primary"
		otherwise="Kantel couldn't update it. Try again."
	>
		<strong>{props.host?.name}</strong> fetches kantel-host {props.host?.updateAvailable}, checks it against the
		release's checksums and restarts on it. Its sandboxes keep running, but SSH sessions, terminals and port connections
		to them drop for the few seconds it takes to reconnect.
	</ConfirmHostDialog>
);

export const RemoveDialog = (props: ConfirmProps) => (
	<ConfirmHostDialog
		{...props}
		title="Remove this host?"
		action="Remove"
		variant="danger"
		otherwise="Kantel couldn't remove it. Try again."
	>
		This revokes <strong>{props.host?.name}</strong>'s credential, so it's cut off at once. Its sandboxes can't be
		reached until it joins again.
	</ConfirmHostDialog>
);
