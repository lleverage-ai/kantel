// Adding a host (compute console): the one-time join command to run on the new machine, made as soon as it shows,
// then a wait for the machine to join. Add host's dialog and the first run's first step share it. Where the address in
// the command is the control plane's loopback (a default install's `http://127.0.0.1:58090`), no other machine could
// follow it: a warning says so and, for a super-admin, takes the address hosts should use instead, then makes the
// command again with it. It is made again too once its token has run out.

import { type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "../primitives/button.tsx";
import { useNow } from "../primitives/clock.ts";
import { Disclosure, TextField } from "../primitives/controls.tsx";
import { useLoad } from "../primitives/load.ts";
import { CommandBlock } from "../primitives/one-time-secret.tsx";
import { usePageShown } from "../primitives/page-shown.ts";
import { Skeleton } from "../primitives/spinner.tsx";
import { StatusLabel } from "../primitives/status.tsx";
import { Notice } from "../primitives/surface.tsx";
import { expiresText, type Host, type HostJoin, type HostsSource, type PublicUrl } from "./compute-model.ts";
import { messageOf } from "./parts.tsx";

/** How often the wait reads the hosts again, and the longest between two reads while they keep failing. */
const POLL_MS = 3000;
const FAILING_POLL_MS = 60_000;
/** How long the wait is before it says what to run on the host: an install fetches its images before it joins. */
const SLOW_MS = 120_000;
/** The least time from one command to the next made in its place, however wrong this machine's clock is. */
const AGAIN_MS = 60_000;

export type HostJoinInput = {
	readonly name?: string;
	readonly labels?: Readonly<Record<string, string>>;
	/** The pool's ID; absent, the default pool. */
	readonly pool?: string;
};

export interface HostJoinCommandProps {
	readonly source: HostsSource;
	/** The new host's name, labels and pool, which go with its token: a change makes the command again. */
	readonly input?: HostJoinInput;
	/** The page's own time as this first shows, which ticks on from there; absent, the clock's. */
	readonly now?: number;
	/** How long the wait is before it says what to run on the host, for a story. */
	readonly slowMs?: number;
	/** A host joined with one of the commands made here (`joinedHost`). */
	readonly onJoined?: (host: Host) => void;
	/** Stops reading the hosts, for a story whose fixtures never change. */
	readonly poll?: boolean;
	/**
	 * Under the command and what the machine needs, and folded with them while hosts can't reach the console: the wait
	 * for the host, which only means something once the command can be run.
	 */
	readonly after?: ReactNode;
	/** Whether hosts can't reach the console, so the address is the step's first job: told once known, and as it changes. */
	readonly onBlocked?: (blocked: boolean) => void;
}

/** `http://127.0.0.1:58090` alone, or an origin: what the public URL field accepts. */
export function looksLikeOrigin(text: string): boolean {
	return /^https?:\/\/[^/\s?#]+\/?$/i.test(text.trim());
}

/**
 * The join command, the loopback warning when it needs one, what the machine needs, and the wait for it. Makes a
 * new command whenever `input` changes, the public URL is set, or the last one has run out while the page is on screen.
 */
export function HostJoinCommand({
	source,
	input,
	now: nowAtFirst,
	slowMs = SLOW_MS,
	onJoined,
	poll = true,
	after,
	onBlocked,
}: HostJoinCommandProps) {
	const [made, setMade] = useState<{ readonly join?: HostJoin; readonly at?: number; readonly error?: string }>({});
	const [generation, setGeneration] = useState(0);
	const inputKey = JSON.stringify(input ?? {});
	const latestInput = useRef(input);
	latestInput.current = input;
	// The tokens of every command made here: an earlier one may be the one that was run.
	const tokens = useRef(new Set<string>());
	// The hosts there before any command is shown.
	const waiting = poll && onJoined !== undefined;
	const baseline = useHostBaseline(source, waiting);

	useEffect(() => {
		// `generation` makes the command again after the public URL changes; `inputKey` after the name or labels do.
		void generation;
		void inputKey;
		if (baseline.known === undefined) return;
		let live = true;
		setMade({});
		source.join(latestInput.current ?? {}).then(
			(join) => {
				tokens.current.add(join.id);
				if (live) setMade({ join, at: Date.now() });
			},
			(caught: unknown) => {
				if (live) setMade({ error: messageOf(caught, "Kantel couldn't make a join command. Try again.") });
			},
		);
		return () => {
			live = false;
		};
	}, [source, inputKey, generation, baseline.known]);

	// The public URL, where this person may see and set it. An older gateway without the route leaves the warning out.
	const publicUrl = useLoad(
		() => (source.publicUrl === undefined ? Promise.resolve(undefined) : source.publicUrl.get()),
		[source],
	);
	const [shownUrl, setShownUrl] = useState<PublicUrl>();
	const url = shownUrl ?? (publicUrl.state.status === "ready" ? publicUrl.state.value : undefined);

	useJoinWait(source, waiting ? baseline.known : undefined, tokens.current, onJoined);

	const shown = usePageShown();
	const tick = useNow(1000, shown);
	// Against the real time: the shared clock's is an old one until it has been listened to.
	const [ahead] = useState(() => (nowAtFirst === undefined ? 0 : nowAtFirst - Date.now()));
	const now = tick + ahead;
	const age = made.at === undefined ? 0 : tick - made.at;
	const ranOut = made.join !== undefined && now >= made.join.expiresAt && age >= AGAIN_MS;
	useEffect(() => {
		if (ranOut && shown) setGeneration((value) => value + 1);
	}, [ranOut, shown]);
	// While other machines can't reach the console, the command works only on this machine: say so before it, with the
	// field that fixes it, so the address is set before the command is copied.
	const unreachable = url?.loopback === true && source.publicUrl !== undefined;
	const urlRead = publicUrl.state.status !== "loading";
	useEffect(() => {
		if (urlRead) onBlocked?.(unreachable);
	}, [onBlocked, urlRead, unreachable]);
	const command =
		baseline.error !== undefined && baseline.known === undefined ? (
			<Notice level="error">{baseline.error}</Notice>
		) : made.error !== undefined ? (
			<Notice
				level="error"
				action={
					<Button size="sm" onClick={() => setGeneration((value) => value + 1)}>
						Try again
					</Button>
				}
			>
				{made.error}
			</Notice>
		) : made.join === undefined ? (
			<div aria-busy="true">
				<Skeleton lines={2} />
			</div>
		) : (
			<CommandBlock command={made.join.command} copyLabel="Copy" prompt />
		);
	const requirements = (
		<p className="m-0 text-sm text-muted">
			Linux on x86_64 or arm64 with /dev/kvm, as root, with outbound HTTPS.{" "}
			{made.join === undefined
				? "The token works once."
				: `The token works once and ${expiresText(made.join.expiresAt, now).toLowerCase()}.`}
		</p>
	);
	const slow =
		waiting && made.join !== undefined && age >= slowMs ? (
			<p className="m-0 text-sm text-muted" role="status">
				Nothing yet? On the host, run{" "}
				<code className="rounded-xs bg-active px-1 font-mono text-code whitespace-nowrap text-fg">
					sudo kantel-host doctor
				</code>
				.
			</p>
		) : null;
	const warning = unreachable ? (
		<LoopbackWarning
			url={url}
			onSave={async (next) => {
				const saved = await (source.publicUrl as NonNullable<HostsSource["publicUrl"]>).set(next);
				setShownUrl(saved);
				setGeneration((value) => value + 1);
			}}
		/>
	) : null;
	return (
		<div className="kt-host-join flex min-w-0 flex-col gap-3">
			{/* Before the command, not instead of it: it runs as it is on this machine, and the field fixes it for others. */}
			{warning}
			{/* While other machines can't reach the console, the address is the one thing to do: the command, which works on
			    this machine only, waits behind a fold rather than inviting a copy that fails on the host. */}
			{unreachable ? (
				<Disclosure summary="Run it on this machine instead">
					<div className="flex min-w-0 flex-col gap-3">
						{command}
						{requirements}
						{slow}
						{after}
					</div>
				</Disclosure>
			) : (
				<>
					{command}
					{requirements}
					{slow}
					{after}
				</>
			)}
		</div>
	);
}

/** "Waiting for the host", while the wait runs: a breathing dot and the words, announced politely. */
export function JoinWaiting() {
	return (
		// The list's "Starting": a breathing dot and the words, so it reads as something under way, not an empty radio.
		<span className="kt-host-join-waiting text-sm" role="status">
			<StatusLabel status="working">Waiting for the host</StatusLabel>
		</span>
	);
}

const NO_HOSTS: ReadonlySet<string> = new Set();

/**
 * Calls `read` after `first` ms and then every POLL_MS until it answers true, twice as long after each failure in a row.
 * One that comes due while the tab is hidden is made as it's shown again. Returns what stops it.
 */
function readUntil(read: () => Promise<boolean>, first: number): () => void {
	let live = true;
	let wait = POLL_MS;
	let timer: ReturnType<typeof setTimeout>;
	const again = (done: boolean) => {
		if (live && !done) timer = setTimeout(tick, wait);
	};
	const tick = () => {
		if (document.visibilityState === "hidden") {
			document.addEventListener("visibilitychange", tick, { once: true });
			return;
		}
		read().then(
			(done) => {
				wait = POLL_MS;
				again(done);
			},
			() => {
				again(false);
				wait = Math.min(wait * 2, FAILING_POLL_MS);
			},
		);
	};
	timer = setTimeout(tick, first);
	return () => {
		live = false;
		clearTimeout(timer);
		document.removeEventListener("visibilitychange", tick);
	};
}

/**
 * The ids of the hosts there when adding one began, read once per source (and tried again until a read succeeds), so
 * neither making the command again nor a failed read in the wait forgets which hosts were already there. With no wait
 * (`on` false) there's nothing to compare with, and it's empty at once.
 */
function useHostBaseline(
	source: HostsSource,
	on: boolean,
): { readonly known?: ReadonlySet<string>; readonly error?: string } {
	const [state, setState] = useState<{ readonly known?: ReadonlySet<string>; readonly error?: string }>({});
	useEffect(() => {
		if (!on) {
			setState({ known: NO_HOSTS });
			return;
		}
		let live = true;
		setState({});
		const stop = readUntil(async () => {
			try {
				const hosts = await source.list();
				if (live) setState({ known: new Set(hosts.map((host) => host.id)) });
				return true;
			} catch (caught) {
				if (live) setState({ error: messageOf(caught, "Kantel couldn't read the hosts. Trying again.") });
				throw caught;
			}
		}, 0);
		return () => {
			live = false;
			stop();
		};
	}, [source, on]);
	return state;
}

/**
 * The host that joined with one of `tokens`: not one of `known` (the hosts there before), nor one that someone else's
 * command joined meanwhile.
 */
export const joinedHost = (hosts: readonly Host[], known: ReadonlySet<string>, tokens: ReadonlySet<string>) =>
	hosts.find((host) => !known.has(host.id) && host.joinTokenId !== undefined && tokens.has(host.joinTokenId));

/**
 * Reads the hosts every few seconds once `known` (the hosts there before) is set, and calls `onJoined` with the one that
 * joined with a command made here (`joinedHost`). A failed read is tried again, against the same `known`.
 */
function useJoinWait(
	source: HostsSource,
	known: ReadonlySet<string> | undefined,
	tokens: ReadonlySet<string>,
	onJoined: ((host: Host) => void) | undefined,
) {
	const latest = useRef(onJoined);
	latest.current = onJoined;
	useEffect(() => {
		if (known === undefined) return;
		let live = true;
		const stop = readUntil(async () => {
			const joined = joinedHost(await source.list(), known, tokens);
			if (joined !== undefined && live) latest.current?.(joined);
			return joined !== undefined;
		}, POLL_MS);
		return () => {
			live = false;
			stop();
		};
	}, [source, known, tokens]);
}

/** The command's address is the control plane's loopback: say so, and take the one hosts should use. */
function LoopbackWarning({ url, onSave }: { url: PublicUrl; onSave: (url: string) => Promise<void> }) {
	const [text, setText] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const save = () => {
		// Enter in the field while a save runs: one at a time.
		if (busy) return;
		if (!looksLikeOrigin(text)) {
			setError("Write an address such as https://kantel.example.com, with no path.");
			return;
		}
		setBusy(true);
		setError(undefined);
		onSave(text.trim()).then(
			() => {
				setBusy(false);
				setText("");
			},
			(caught: unknown) => {
				setBusy(false);
				setError(messageOf(caught, "Kantel couldn't save the address. Try again."));
			},
		);
	};
	return (
		<Notice level="warning">
			<div className="flex min-w-0 flex-col gap-2">
				{/* A heading line, then the instruction under it: the callout reads as what's wrong, then what to do. */}
				<span className="flex min-w-0 flex-col gap-0.5">
					<strong className="font-medium text-fg">Other machines can't reach {url.publicUrl}.</strong>
					<span>Give the console an address hosts can reach, and the install command will use it.</span>
				</span>
				<form
					className="flex min-w-0 items-end gap-2 max-sm:flex-col max-sm:items-stretch"
					onSubmit={(event) => {
						event.preventDefault();
						save();
					}}
				>
					<TextField
						className="min-w-0 flex-1"
						label="Public URL"
						type="url"
						inputMode="url"
						placeholder="https://kantel.example.com"
						value={text}
						onChange={(event) => setText(event.currentTarget.value)}
						mono
						spellCheck={false}
						autoCapitalize="off"
						{...(error === undefined ? {} : { error })}
					/>
					<Button type="submit" variant="primary" size="md" busy={busy}>
						Save
					</Button>
				</form>
			</div>
		</Notice>
	);
}
