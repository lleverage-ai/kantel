// Renaming a sandbox where its name is, in its row or on its page.

import { useEffect, useRef, useState } from "react";
import { inputClass } from "../primitives/controls.tsx";
import type { Sandbox } from "./compute-model.ts";
import { typedName } from "./new-sandbox-form.ts";
import { messageOf } from "./parts.tsx";
import type { SandboxMenuCalls } from "./sandbox-actions.tsx";

/** Its name as a field: Enter or leaving it renames, Escape doesn't. A refusal keeps the field and what was typed. */
export function NameField({
	sandbox,
	calls: { source, onChange, asked, onNotice },
	onEnd,
	className,
}: {
	sandbox: Sandbox;
	calls: Pick<SandboxMenuCalls, "source" | "onChange" | "asked" | "onNotice">;
	onEnd: () => void;
	className: string;
}) {
	const [draft, setDraft] = useState(sandbox.name);
	const [busy, setBusy] = useState(false);
	const input = useRef<HTMLInputElement>(null);
	useEffect(() => {
		// After the menu that asked for it has given its button focus back.
		requestAnimationFrame(() => input.current?.select());
	}, []);
	const save = async () => {
		const name = draft.trim();
		if (source.rename === undefined || busy) return;
		if (name === "" || name === sandbox.name) return onEnd();
		setBusy(true);
		onNotice(undefined);
		try {
			const since = asked(sandbox.id);
			onChange(await source.rename(sandbox.id, name), sandbox.id, since);
			onEnd();
		} catch (caught) {
			onNotice({ level: "error", text: messageOf(caught, `Kantel couldn't rename ${sandbox.name}. Try again.`) });
			input.current?.focus();
			setBusy(false);
		}
	};
	return (
		<input
			ref={input}
			className={`${inputClass} font-medium ${className}`}
			aria-label={`New name for ${sandbox.name}`}
			title="Enter renames it, and its address stays. Escape leaves it."
			spellCheck={false}
			autoCapitalize="off"
			value={draft}
			// Not disabled, which would take its focus.
			readOnly={busy}
			onChange={(event) => setDraft(typedName(event.currentTarget.value))}
			onKeyDown={(event) => {
				if (event.key !== "Enter" && event.key !== "Escape") return;
				event.preventDefault();
				if (event.key === "Enter") void save();
				else onEnd();
			}}
			onBlur={() => void save()}
		/>
	);
}
