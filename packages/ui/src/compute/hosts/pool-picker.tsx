// A choice of pool, for an account with more than one: Add host's and New sandbox's. Kept apart from host-pools.tsx so
// New sandbox on the Sandboxes page doesn't pull in the Hosts page's pool management UI.

import { SelectField } from "../../primitives/controls.tsx";
import type { Pool } from "../compute-model.ts";

/** A pool as a choice: its name, and that it's the default when its name doesn't say so. */
export const poolLabel = (pool: Pool): string =>
	pool.default && pool.name !== "default" ? `${pool.name} (default)` : pool.name;

/**
 * A choice of pool, for an account with more than one: Add host's, and New sandbox's. The default is chosen at first.
 * `hint`: what the choice does; absent, Add host's.
 */
export function PoolPicker({
	pools,
	value,
	onChange,
	hint = "The pool the new host joins. Changing it makes the command again.",
	error,
}: {
	pools: readonly Pool[];
	value: string;
	onChange: (poolId: string) => void;
	hint?: string;
	/** Why the pool picked can't be used, shown under the picker. */
	error?: string;
}) {
	const ordered = [...pools].sort((a, b) =>
		a.default === b.default ? a.name.localeCompare(b.name) : a.default ? -1 : 1,
	);
	return (
		<SelectField
			label="Pool"
			hint={hint}
			value={value}
			onChange={(event) => onChange(event.currentTarget.value)}
			options={ordered.map((pool) => ({ value: pool.id, label: poolLabel(pool) }))}
			{...(error === undefined ? {} : { error })}
		/>
	);
}
