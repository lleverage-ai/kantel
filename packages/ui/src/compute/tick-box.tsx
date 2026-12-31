// The checkbox that ticks a sandbox in the list, or all of them.

import { useEffect, useRef } from "react";

/**
 * A row's checkbox, or the head's for all of them: `indeterminate` when some are ticked. Above a row's link, which a
 * near miss would open, so its target reaches past it into the space around it, taking none: 34px, or 46px for a thumb
 * (`touch`).
 */
export function TickBox({
	id,
	label,
	checked,
	indeterminate = false,
	disabled = false,
	touch = false,
	onChange,
}: {
	id?: string;
	touch?: boolean;
	label: string;
	checked: boolean;
	indeterminate?: boolean;
	disabled?: boolean;
	onChange: (on: boolean) => void;
}) {
	const ref = useRef<HTMLInputElement>(null);
	useEffect(() => {
		if (ref.current !== null) ref.current.indeterminate = indeterminate;
	}, [indeterminate]);
	return (
		<label className={`relative z-1 inline-grid flex-none ${touch ? "-m-4 p-4" : "-m-2.5 p-2.5"}`}>
			<input
				ref={ref}
				id={id}
				type="checkbox"
				className="kt-checkbox kt-focusable m-0 grid size-3.5 cursor-pointer disabled:cursor-default"
				aria-label={label}
				checked={checked}
				disabled={disabled}
				onChange={(event) => onChange(event.target.checked)}
			/>
		</label>
	);
}
