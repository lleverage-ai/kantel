import { useEffect } from "react";
import { Skeleton } from "../primitives/spinner.tsx";
import { Notice } from "../primitives/surface.tsx";

/** How the console opens another of the viewer's accounts, or undefined for one they aren't in. */
export type OpenAccount = (accountId: string) => (() => void) | undefined;

/**
 * What a page shows in place of something in another account than the one that's open, as a link can name: the console
 * moves to that account, if the viewer is in it, and the page opens there.
 */
export function OtherAccount({
	thing,
	accountId,
	openAccount,
}: {
	/** What the link was to: "sandbox". */
	thing: string;
	/** The account it is in. */
	accountId: string;
	openAccount: OpenAccount | undefined;
}) {
	const open = openAccount?.(accountId);
	const opens = open !== undefined;
	// biome-ignore lint/correctness/useExhaustiveDependencies: once for each account a link leads to.
	useEffect(() => open?.(), [accountId, opens]);
	return opens ? <Skeleton lines={4} /> : <Notice level="info">This {thing} is in an account you're not in.</Notice>;
}
