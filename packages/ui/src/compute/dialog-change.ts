// The change a dialog makes: one at a time, with why it couldn't be made shown in the dialog.

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { messageOf } from "./compute-model.ts";
import { NamedFailure, sayMissed } from "./missed-changes.tsx";

/** What a dialog shows of its change: that it's on its way, or why it couldn't be made, with the refusal's code. */
interface Shown {
	readonly busy: boolean;
	readonly failure?: string | undefined;
	readonly refusal?: unknown;
}

const NOTHING: Shown = { busy: false };

/**
 * A dialog's one change: it closes once that is made, and otherwise stays with why it couldn't be. A change belongs to
 * the opening it was made from: once that has closed, however it did, its end does nothing to the dialog, opened again
 * since or not, nor to another opened in its place, and why it failed goes to the console's own notice.
 */
export function useDialogChange({
	open = true,
	onClose,
	what,
	otherwise = "Try again.",
}: {
	/** For a dialog that stays mounted while it's closed: whether it's open. */
	open?: boolean;
	/** The dialog closed: by hand, or with its change made. */
	onClose: () => void;
	/** The change, naming what it's about, after "Kantel couldn't": "revoke ci-runner". */
	what: string;
	/** What is said after that when it fails without a reason. */
	otherwise?: string;
}) {
	const [shown, setShown] = useState(NOTHING);
	// This opening's change, while it's on its way.
	const current = useRef<Promise<unknown>>(undefined);
	const end = useCallback(() => {
		current.current = undefined;
		setShown(NOTHING);
	}, []);
	// However it closes: the page may take it away, or its `open`, without `close`.
	useLayoutEffect(() => (open ? end : undefined), [open, end]);
	const close = () => {
		end();
		onClose();
	};
	/** Makes the change, unless one is on its way or there is none to make (`undefined`). */
	const make = (change: () => Promise<unknown> | undefined) => {
		const mine = current.current === undefined ? change() : undefined;
		if (mine === undefined) return;
		current.current = mine;
		setShown({ busy: true });
		mine.then(
			() => {
				if (current.current === mine) close();
			},
			(caught: unknown) => {
				const failure = messageOf(caught, `Kantel couldn't ${what}. ${otherwise}`);
				if (current.current !== mine) {
					const named = !(caught instanceof Error) || caught instanceof NamedFailure;
					sayMissed(named ? failure : `Kantel couldn't ${what}: ${failure}`);
					return;
				}
				current.current = undefined;
				setShown({ busy: false, failure, refusal: (caught as { readonly code?: unknown } | null)?.code });
			},
		);
	};
	/** Says what is wrong before a change is made, or with nothing given, takes away what was said. */
	const setFailure = (failure?: string) => setShown(({ busy }) => ({ busy, failure }));
	return { ...shown, setFailure, close, make };
}
