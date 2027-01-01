import { useState } from "react";
import { Button } from "../../primitives/button.tsx";
import { SelectField, TextField } from "../../primitives/controls.tsx";
import { Dialog } from "../../primitives/dialog.tsx";
import type { AccountRole } from "../compute-model.ts";
import { useDialogChange } from "../dialog-change.ts";

/** The roles an invite can give: the owner is whoever made the organisation. */
const INVITE_ROLES: readonly { value: Exclude<AccountRole, "owner">; label: string }[] = [
	{ value: "member", label: "Member" },
	{ value: "admin", label: "Admin" },
];

/** Invite: an email and the role they join with. Errors from the call show in the dialog. */
export function InviteDialog({
	open,
	onClose,
	onInvite,
}: {
	open: boolean;
	onClose: () => void;
	onInvite: (input: { email: string; role: AccountRole }) => Promise<void>;
}) {
	const [email, setEmail] = useState("");
	const [role, setRole] = useState<Exclude<AccountRole, "owner">>("member");
	const { busy, failure, close, make } = useDialogChange({
		open,
		onClose: () => {
			setEmail("");
			setRole("member");
			onClose();
		},
		what: `invite ${email.trim()}`,
		of: undefined,
	});
	const valid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
	const submit = () => {
		if (valid) make(() => onInvite({ email: email.trim(), role }));
	};
	return (
		<Dialog
			open={open}
			title="Invite"
			onClose={close}
			onSubmit={submit}
			actions={
				<>
					<Button onClick={close}>Cancel</Button>
					<Button type="submit" variant="primary" busy={busy} disabled={!valid}>
						Invite
					</Button>
				</>
			}
		>
			<div className="flex w-(--kt-card-width) max-w-full flex-col gap-4 pt-2">
				<TextField
					label="Email"
					type="email"
					value={email}
					onChange={(event) => setEmail(event.currentTarget.value)}
					placeholder="sam@example.com"
					autoComplete="off"
				/>
				<SelectField
					label="Role"
					hint="Admins can invite and remove people too."
					value={role}
					onChange={(event) => setRole(event.currentTarget.value as Exclude<AccountRole, "owner">)}
					options={INVITE_ROLES}
				/>
			</div>
			{failure === undefined ? null : <p className="kt-dialog-error">{failure}</p>}
		</Dialog>
	);
}
