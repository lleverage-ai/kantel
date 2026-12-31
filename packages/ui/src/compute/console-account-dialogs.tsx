// Making an organisation and joining one, over whichever page is open.

import { useEffect, useState } from "react";
import { CreateOrganisationDialog, JoinOrganisationDialog } from "./account-switcher.tsx";
import type { ComputeSource } from "./compute-model.ts";
import type { ConsoleAccounts } from "./console-account.ts";

/** Which of the two is open. An invite's code from its email's link opens Join, whenever it arrives. */
export function useAccountDialog(joinCode: string | undefined) {
	const [dialog, setDialog] = useState<"create" | "join" | undefined>(joinCode === undefined ? undefined : "join");
	useEffect(() => {
		if (joinCode !== undefined) setDialog("join");
	}, [joinCode]);
	return {
		dialog,
		onCreate: () => setDialog("create"),
		onJoin: () => setDialog("join"),
		close: () => setDialog(undefined),
	};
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
					switchTo(await source.accounts.createOrganisation(input));
					reload();
					close();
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
					closeJoin();
				}}
			/>
		</>
	);
}
