// An organisation's own settings, over its people in General: its name, and whether members' tokens work in it.

import { useState } from "react";
import { Button } from "../../primitives/button.tsx";
import { TextField } from "../../primitives/controls.tsx";
import { Switch } from "../../primitives/switch.tsx";
import type { ComputeAccount } from "../compute-model.ts";
import { messageOf } from "../parts.tsx";

/**
 * Whether members' personal access tokens work in the organisation: on by default. Off, a token's call there is refused
 * and members use the console or the organisation's API keys. Applies at once; only an admin may change it.
 */
export function PersonalTokensSwitch({
	account,
	manager,
	onChange,
}: {
	account: ComputeAccount;
	manager: boolean;
	onChange: (policy: "allowed" | "blocked") => Promise<"allowed" | "blocked">;
}) {
	const [policy, setPolicy] = useState(account.personalTokens ?? "allowed");
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<string>();
	return (
		<div className="flex min-w-0 flex-col gap-1 pt-2">
			<Switch
				label="Allow personal access tokens"
				checked={policy === "allowed"}
				busy={busy}
				disabled={!manager}
				hint={
					manager
						? "Members' kantel logins and scripts act here with their own role. Off, they use the console or the organisation's API keys."
						: "Only an admin or owner changes this."
				}
				onChange={(on) => {
					const next = on ? "allowed" : "blocked";
					setBusy(true);
					setFailure(undefined);
					onChange(next).then(
						(saved) => {
							setPolicy(saved);
							setBusy(false);
						},
						(caught: unknown) => {
							setBusy(false);
							setFailure(messageOf(caught, "Kantel couldn't change it. Try again."));
						},
					);
				}}
			/>
			{failure === undefined ? null : <p className="m-0 text-sm text-status-error">{failure}</p>}
		</div>
	);
}

/** The organisation's name: a field an admin can change and save; for anyone else, read only. */
export function NameField({ account, rename }: { account: ComputeAccount; rename?: (name: string) => Promise<void> }) {
	const [name, setName] = useState(account.name);
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<string>();
	const trimmed = name.trim();
	const dirty = rename !== undefined && trimmed !== "" && trimmed !== account.name;
	const save = () => {
		if (!dirty || busy || rename === undefined) return;
		setBusy(true);
		setFailure(undefined);
		rename(trimmed).then(
			() => setBusy(false),
			(caught: unknown) => {
				setBusy(false);
				setFailure(messageOf(caught, "Kantel couldn't rename it. Try again."));
			},
		);
	};
	return (
		<form
			// As wide as the members card under it, so the page's blocks share one right edge.
			className="flex min-w-0 items-end gap-2"
			onSubmit={(event) => {
				event.preventDefault();
				save();
			}}
		>
			<div className="min-w-0 flex-1">
				<TextField
					label="Name"
					// How an edit is kept, since Save shows only once the name changes.
					{...(rename === undefined
						? {}
						: { hint: dirty ? "Save, or press Enter, to rename it." : "Shown to everyone in it." })}
					value={name}
					readOnly={rename === undefined}
					maxLength={100}
					onChange={(event) => setName(event.currentTarget.value)}
					{...(failure === undefined ? {} : { error: failure })}
				/>
			</div>
			{dirty ? (
				<Button type="submit" variant="primary" busy={busy}>
					Save
				</Button>
			) : null}
		</form>
	);
}
