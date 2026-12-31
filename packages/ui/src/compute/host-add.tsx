// Add host: the join command, and what it is made with.

import { useState } from "react";
import { Button } from "../primitives/button.tsx";
import { Disclosure, TextField } from "../primitives/controls.tsx";
import { Dialog } from "../primitives/dialog.tsx";
import { Skeleton } from "../primitives/spinner.tsx";
import { Notice } from "../primitives/surface.tsx";
import type { Host, HostsSource, Pool } from "./compute-model.ts";
import { HostJoinCommand, type HostJoinInput, JoinWaiting } from "./host-join.tsx";
import { PoolPicker } from "./host-pools.tsx";

/** Labels typed as `key=value, key=value`: the pairs, or what's wrong with the first bad one. */
export function parseLabels(text: string): { readonly labels: Record<string, string>; readonly error?: string } {
	const labels: Record<string, string> = {};
	for (const raw of text.split(",")) {
		const pair = raw.trim();
		if (pair === "") continue;
		const match = /^([a-z0-9][a-z0-9._-]*)=([^\s=,]+)$/i.exec(pair);
		if (match === null) return { labels, error: `Write ${pair} as key=value, such as site=fsn1.` };
		labels[match[1] as string] = match[2] as string;
	}
	return { labels };
}

/**
 * Add host: the join command, made as it opens, the loopback warning where it needs one, the new host's name and
 * labels folded away, and a wait for the host that closes the dialog once it joins.
 */
export function AddHostDialog({
	open,
	source,
	pools,
	pool,
	poolsLoading = false,
	poolsFailed = false,
	now,
	poll,
	onJoined,
	onClose,
}: {
	open: boolean;
	source: HostsSource;
	/** The pools a host may join: with more than one, a picker. */
	pools?: readonly Pool[];
	/** The pool chosen at first; absent, the default. */
	pool?: string;
	/** The pools are still being read: the command waits for them, so it isn't made twice. */
	poolsLoading?: boolean;
	/** The pools couldn't be read: the host joins the default, and the dialog says so. */
	poolsFailed?: boolean;
	now: number;
	poll: boolean;
	onJoined: (host: Host) => void;
	onClose: () => void;
}) {
	// While hosts can't reach the console, the dialog asks for its address: the wait goes with the folded command.
	const [blocked, setBlocked] = useState(false);
	return (
		<Dialog
			open={open}
			title="Add host"
			onClose={onClose}
			actions={
				<>
					<span className="mr-auto flex items-center">{poll && !blocked ? <JoinWaiting /> : null}</span>
					{/* Not Done: once a host has joined, the dialog has closed by itself. */}
					<Button onClick={onClose}>Close</Button>
				</>
			}
		>
			{open && poolsLoading ? (
				<div aria-busy="true">
					<Skeleton lines={2} />
				</div>
			) : open ? (
				<AddHostBody
					poolsFailed={poolsFailed}
					source={source}
					{...(pools === undefined ? {} : { pools })}
					{...(pool === undefined ? {} : { pool })}
					now={now}
					poll={poll}
					onJoined={onJoined}
					blocked={blocked}
					onBlocked={setBlocked}
				/>
			) : null}
		</Dialog>
	);
}

function AddHostBody({
	source,
	pools,
	pool: poolAtFirst,
	poolsFailed = false,
	now,
	poll,
	onJoined,
	blocked,
	onBlocked,
}: {
	source: HostsSource;
	pools?: readonly Pool[];
	pool?: string;
	poolsFailed?: boolean;
	now: number;
	poll: boolean;
	onJoined: (host: Host) => void;
	blocked: boolean;
	onBlocked: (blocked: boolean) => void;
}) {
	// The pool to join, chosen only where there is more than one: else the token names none and the host joins the
	// default. It goes with the token at once, so a change makes the command again.
	const choosing = pools !== undefined && pools.length > 1;
	const [chosen, setChosen] = useState(poolAtFirst);
	const pool = choosing
		? (pools.find((each) => each.id === chosen) ?? pools.find((each) => each.default) ?? pools[0])?.id
		: undefined;
	const [name, setName] = useState("");
	const [labelsText, setLabelsText] = useState("");
	const [input, setInput] = useState<HostJoinInput>({});
	const { labels, error: labelsError } = parseLabels(labelsText);
	const pending: HostJoinInput = {
		...(name.trim() === "" ? {} : { name: name.trim() }),
		...(Object.keys(labels).length === 0 ? {} : { labels }),
	};
	const changed = JSON.stringify(pending) !== JSON.stringify(input);
	const joining: HostJoinInput = { ...input, ...(choosing && pool !== undefined ? { pool } : {}) };
	return (
		<div className="flex min-w-0 flex-col gap-3 pt-1 text-fg">
			{choosing && pool !== undefined ? <PoolPicker pools={pools} value={pool} onChange={setChosen} /> : null}
			{poolsFailed ? (
				<Notice level="warning">Kantel couldn't read the pools, so this host joins the default pool.</Notice>
			) : null}
			<span className="text-sm font-medium">{blocked ? "Give hosts an address" : "Run this on the host"}</span>
			<HostJoinCommand
				source={source}
				input={joining}
				now={now}
				onJoined={onJoined}
				poll={poll}
				onBlocked={onBlocked}
				after={poll && blocked ? <JoinWaiting /> : undefined}
			/>
			<Disclosure summary="Name and labels">
				<div className="flex min-w-0 flex-col gap-3">
					<TextField
						label="Name"
						hint="Optional. Empty uses the machine's hostname."
						value={name}
						onChange={(event) => setName(event.currentTarget.value)}
						placeholder="hetzner-fsn1-03"
						mono
						spellCheck={false}
					/>
					<TextField
						label="Labels"
						hint="Optional. Comma-separated key=value pairs."
						value={labelsText}
						onChange={(event) => setLabelsText(event.currentTarget.value)}
						placeholder="site=fsn1, tier=microvm"
						mono
						spellCheck={false}
						{...(labelsError === undefined ? {} : { error: labelsError })}
					/>
					<div>
						<Button disabled={!changed || labelsError !== undefined} onClick={() => setInput(pending)}>
							Make the command again
						</Button>
					</div>
				</div>
			</Disclosure>
		</div>
	);
}
