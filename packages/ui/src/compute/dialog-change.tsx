// The change a dialog makes: one at a time, with why it couldn't be made shown in the dialog.

import { type ReactNode, useState } from "react";
import { Button } from "../primitives/button.tsx";
import { Dialog } from "../primitives/dialog.tsx";
import { messageOf } from "./compute-model.ts";

/** A dialog's one change: it closes once that is made, and otherwise stays with why it couldn't be. */
export function useDialogChange(onClose: () => void, otherwise: string) {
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

/** Asks before a delete; stays open with the reason when it fails. */
export function ConfirmDelete({
	open,
	title,
	children,
	onClose,
	onDelete,
}: {
	open: boolean;
	title: string;
	children: ReactNode;
	onClose: () => void;
	onDelete: () => Promise<void>;
}) {
	const { busy, failure, close, make } = useDialogChange(onClose, "Kantel couldn't delete it. Try again.");
	return (
		<Dialog
			open={open}
			title={title}
			onClose={close}
			actions={
				<>
					<Button onClick={close}>Cancel</Button>
					<Button variant="danger" busy={busy} onClick={() => make(onDelete())}>
						Delete
					</Button>
				</>
			}
		>
			{children}
			{failure === undefined ? null : <p className="kt-dialog-error">{failure}</p>}
		</Dialog>
	);
}
