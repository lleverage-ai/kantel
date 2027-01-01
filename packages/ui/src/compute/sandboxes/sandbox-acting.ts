// Asking a sandbox to stop, pause, resume or recover, one at a time, and renaming it, from its row or its page.

import { useEffect, useRef, useState } from "react";
import { focusLost } from "../../primitives/focus.ts";
import type { Sandbox } from "../compute-model.ts";
import { type ACTING_STATES, messageOf } from "../parts.tsx";
import { noteRunAsked } from "../run-requests.ts";
import type { SandboxMenuCalls } from "./sandbox-actions.tsx";

export function useActing(
	sandbox: Sandbox | undefined,
	{ source, onChange, asked, onNotice }: Pick<SandboxMenuCalls, "source" | "onChange" | "asked" | "onNotice">,
	renamingFirst = false,
) {
	// The one of these on its way. While it is, the state says what it does, and none can be pressed again.
	const [busy, setBusy] = useState<keyof typeof ACTING_STATES>();
	const [renaming, setRenaming] = useState(renamingFirst);

	// What had focus may go once it has worked (Resume, the name's field): the first link or ⋯ in `place` has it then.
	const place = useRef<HTMLElement | null>(null);
	const regain = useRef(false);
	// biome-ignore lint/correctness/useExhaustiveDependencies: these changes are what takes it away.
	useEffect(() => {
		if (regain.current && focusLost()) {
			place.current?.querySelector<HTMLElement>(".kt-menu-trigger, a[href]:not([tabindex='-1'])")?.focus();
		}
		regain.current = false;
	}, [sandbox?.state, sandbox?.unresponsive, renaming]);

	const act = async (what: keyof typeof ACTING_STATES) => {
		if (sandbox === undefined || busy !== undefined) return;
		setBusy(what);
		onNotice(undefined);
		regain.current = true;
		try {
			// An answer overtaken by a later change to it (a Delete) is dropped.
			const since = asked(sandbox.id);
			noteRunAsked(sandbox.id);
			const box = await source[what](sandbox.id);
			onChange(box, box.id, since);
		} catch (caught) {
			regain.current = false;
			onNotice({ level: "error", text: messageOf(caught, `Kantel couldn't ${what} ${sandbox.name}. Try again.`) });
		} finally {
			setBusy(undefined);
		}
	};
	return {
		place,
		busy,
		act,
		/** Its name is a field (`NameField`). */
		renaming,
		rename: () => setRenaming(true),
		renamed: () => {
			regain.current = true;
			setRenaming(false);
		},
	};
}

export type Acting = ReturnType<typeof useActing>;
