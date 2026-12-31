// Whose console it is: who is signed in, the accounts they have, the one that's open, and moving to another.

import { useCallback, useEffect, useMemo, useState } from "react";
import { useLoad } from "../primitives/load.ts";
import type { ComputeAccount, ComputeSource, ComputeViewer } from "./compute-model.ts";
import { LIST_PARAMS, type Navigate, pathAfterAccountSwitch } from "./compute-paths.ts";
import { sayMissed } from "./missed-changes.tsx";
import type { OpenAccount } from "./other-account.tsx";
import { useChunk } from "./shown-page.ts";

const ACCOUNT_KEY = "kantel.compute.account";

function keptAccount(): string | undefined {
	try {
		return localStorage.getItem(ACCOUNT_KEY) ?? undefined;
	} catch {
		return undefined;
	}
}

function keepAccount(id: string): void {
	try {
		localStorage.setItem(ACCOUNT_KEY, id);
	} catch {
		// No storage (a private window): the console opens on the personal account next time.
	}
}

export interface ConsoleAccounts {
	/** The person signed in, once read. */
	readonly me: ComputeViewer | undefined;
	/** Their accounts, once read. */
	readonly list: readonly ComputeAccount[] | undefined;
	/** The one that's open. */
	readonly account: ComputeAccount | undefined;
	/** Why either couldn't be read, and how to read both again. */
	readonly failed: { readonly error: unknown; readonly retry: () => void } | undefined;
	/** Reads the accounts again. */
	readonly reload: () => void;
	/** Opens an account and remembers it, leaving a page that is the last one's. */
	readonly switchTo: (account: ComputeAccount) => void;
	readonly openAccount: OpenAccount;
}

export function useConsoleAccounts({
	source,
	pathname,
	search,
	base,
	navigate,
	initialAccountId,
}: {
	source: ComputeSource | undefined;
	pathname: string;
	search: string;
	base: string;
	navigate: Navigate;
	initialAccountId: string | undefined;
}): ConsoleAccounts {
	const viewer = useLoad(
		() => (source === undefined ? Promise.reject(new Error("no source")) : source.accounts.viewer()),
		[source],
		{ initial: source?.accounts.initialViewer, skip: source === undefined },
	);
	const accounts = useLoad(
		() => (source === undefined ? Promise.reject(new Error("no source")) : source.accounts.list()),
		[source],
		{ initial: source?.accounts.initialAccounts, skip: source === undefined },
	);
	const [accountId, setAccountId] = useState<string | undefined>(() => initialAccountId ?? keptAccount());

	const list = accounts.state.status === "ready" ? accounts.state.value : undefined;
	// A filtered list's address names its account, which wins while it's there, and stays open after.
	const address = useMemo(() => new URLSearchParams(search), [search]);
	const listAccount = list?.find((each) => each.id === address.get("account"))?.id;
	useEffect(() => {
		if (listAccount !== undefined) setAccountId(listAccount);
	}, [listAccount]);
	const account = useMemo(
		() =>
			list?.find((each) => each.id === (listAccount ?? accountId)) ??
			list?.find((each) => each.kind === "personal") ??
			list?.[0],
		[list, listAccount, accountId],
	);
	// For a link to something in another of the viewer's accounts. Not remembered: the next visit opens on the one they
	// chose.
	const openAccount = useCallback<OpenAccount>(
		(id) => (list?.some((each) => each.id === id) ? () => setAccountId(id) : undefined),
		[list],
	);
	const switchTo = useCallback(
		(next: ComputeAccount) => {
			setAccountId(next.id);
			keepAccount(next.id);
			// A list's filters (a host, who made it) are the last account's too.
			const filtered = LIST_PARAMS.some((name) => address.has(name));
			const away = pathAfterAccountSwitch(pathname, base) ?? (filtered ? pathname : undefined);
			if (away !== undefined) navigate(away);
		},
		[pathname, address, base, navigate],
	);

	const unread = [viewer.state, accounts.state].find((state) => state.status === "error");
	return {
		me: viewer.state.status === "ready" ? viewer.state.value : undefined,
		list,
		account,
		failed:
			unread === undefined
				? undefined
				: {
						error: unread.error,
						retry: () => {
							viewer.reload();
							accounts.reload();
						},
					},
		reload: accounts.reload,
		switchTo,
		openAccount,
	};
}

/** Which of the two is open. An invite's code from its email's link opens Join, whenever it arrives. */
export function useAccountDialog(joinCode: string | undefined) {
	const [dialog, setDialog] = useState<"create" | "join" | undefined>(joinCode === undefined ? undefined : "join");
	useEffect(() => {
		if (joinCode !== undefined) setDialog("join");
	}, [joinCode]);
	const chunk = useChunk(dialog === undefined ? undefined : "account-dialogs");
	// Not to be had: said, and let go of, so asking for it again tries again.
	useEffect(() => {
		if (chunk.error === undefined) return;
		sayMissed("Kantel couldn't open that. Check your connection and try again.");
		setDialog(undefined);
	}, [chunk.error]);
	return {
		dialog,
		/** What draws them, once one is asked for. */
		dialogs: chunk.mod,
		onCreate: () => setDialog("create"),
		onJoin: () => setDialog("join"),
		close: () => setDialog(undefined),
	};
}
