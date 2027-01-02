// The search over a list: a field that narrows what shows as it is typed in, with the key that goes to it (`/`, which its
// page binds with `useShortcuts`) in it while it is empty.

import type { Ref } from "react";
import { TextField } from "../primitives/controls.tsx";
import { useShortcutsOn } from "../primitives/shortcuts.ts";
import { Kbd } from "../primitives/spinner.tsx";

export function ListSearch({
	ref,
	label,
	over,
	value,
	onChange,
	onEnter,
	narrow,
}: {
	ref: Ref<HTMLInputElement>;
	/** What it searches, for who can't see the list: "Search sandboxes". */
	label: string;
	/** What of each it looks in: "name, address or ID". A phone has no room to say. */
	over: string;
	value: string;
	onChange: (value: string) => void;
	/** Enter: on to what it found. */
	onEnter: () => void;
	/** A phone. */
	narrow: boolean;
}) {
	const shortcutsOn = useShortcutsOn();
	return (
		<span className="relative block">
			<TextField
				ref={ref}
				label={label}
				hideLabel
				type="search"
				placeholder={narrow ? "Search" : `Search ${over}`}
				{...(shortcutsOn ? { "aria-keyshortcuts": "/" } : {})}
				value={value}
				onChange={(event) => onChange(event.currentTarget.value)}
				onKeyDown={(event) => {
					if (event.key === "Enter" && !event.nativeEvent.isComposing) onEnter();
				}}
			/>
			{value !== "" || !shortcutsOn || narrow ? null : (
				<span
					className="pointer-events-none absolute inset-y-0 right-2 flex items-center pointer-coarse:hidden"
					aria-hidden="true"
				>
					<Kbd>/</Kbd>
				</span>
			)}
		</span>
	);
}
