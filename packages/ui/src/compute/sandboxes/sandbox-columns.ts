// The sandboxes table's columns, which its head and its rows share.

import { th } from "../parts.tsx";

/** The table's cells, a step closer than another page's: more columns on a line, and one line a sandbox. */
export const head = `${th} block content-center px-2.5`;
export const cell = "block content-center px-2.5 whitespace-nowrap";

/** Each column's width: its longest usual value's. The name takes the room they leave, and truncates. */
export const column = {
	tick: "flex! w-7.5 flex-none items-center pr-0",
	name: "min-w-32 flex-1",
	machine: "w-34 flex-none",
	stops: "w-26 flex-none",
	snapshot: "w-22 flex-none",
	cost: "w-22 flex-none text-right",
	usage: "w-30 flex-none",
	actions: "w-26 flex-none",
} as const;

/** The two whose usual values depend on the list: whether a host is away, and whether it says who made each. */
export type Widths = { readonly state: string; readonly created: string };
