// Asking before a change that is only a yes or no.

import type { ReactNode } from "react";
import { Button } from "../primitives/button.tsx";
import { Dialog } from "../primitives/dialog.tsx";
import { useDialogChange } from "./dialog-change.ts";

interface ConfirmProps {
	/** For one that stays mounted while it's closed: whether it's open. */
	open?: boolean;
	title: string;
	/** Which change it is, by its record's ID (`useDialogChange`). */
	of: string | undefined;
	/** What it does. */
	children: ReactNode;
	onClose: () => void;
	onConfirm: () => Promise<unknown> | undefined;
}

/** Asks before a change, `children` saying what it does; stays open with the reason when it fails. */
export function ConfirmDialog({
	open = true,
	title,
	action,
	variant = "danger",
	what,
	of,
	children,
	onClose,
	onConfirm,
}: ConfirmProps & {
	/** What the button that makes the change says. */
	action: string;
	variant?: "primary" | "danger";
	/** The change, naming what it's about, after "Kantel couldn't": "revoke ci-runner". */
	what: string;
}) {
	const { busy, failure, close, make } = useDialogChange({ open, onClose, what, of });
	return (
		<Dialog
			open={open}
			title={title}
			onClose={close}
			actions={
				<>
					<Button onClick={close}>Cancel</Button>
					<Button variant={variant} busy={busy} onClick={() => make(onConfirm)}>
						{action}
					</Button>
				</>
			}
		>
			{children}
			{failure === undefined ? null : <p className="kt-dialog-error">{failure}</p>}
		</Dialog>
	);
}

/** Asks before a delete, of what `name` names. */
export const ConfirmDelete = ({ name, ...props }: ConfirmProps & { name: string | undefined }) => (
	<ConfirmDialog {...props} action="Delete" what={`delete ${name}`} />
);
