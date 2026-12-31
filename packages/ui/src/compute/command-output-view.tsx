// What a command printed, under its row in a sandbox's Logs: the end its list had at once, then its last page, with the
// ones before it a press away. While it runs, its last page as it grows.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "../primitives/button.tsx";
import { CopyButton } from "../primitives/controls.tsx";
import { bytesText } from "../primitives/format.ts";
import {
	followOutput,
	isLast,
	lastPage,
	type OutputPage,
	type OutputPages,
	pageAfter,
	pageBefore,
	STREAMS,
} from "./command-output.ts";
import type { CommandOutputSource, CommandStream, OutputRange, SandboxCommand } from "./compute-model.ts";
import { messageOf } from "./parts.tsx";

export interface CommandOutputProps {
	readonly source: CommandOutputSource;
	readonly sandboxId: string;
	readonly command: SandboxCommand;
	/** Follow it while it runs; else its last page is read, and again as its list says it printed more. */
	readonly live: boolean;
	/** Moves on each time it is stopped here: what it printed to the end is read then, whatever its list had by then. */
	readonly stops?: number;
	/** The page is on screen: nothing is read while it isn't. */
	readonly onScreen: boolean;
	/** It ended while it was followed. */
	readonly onEnded: (command: SandboxCommand) => void;
}

export function CommandOutput({ source, sandboxId, command, live, stops = 0, onScreen, onEnded }: CommandOutputProps) {
	const [pages, setPages] = useState<OutputPages>({});
	const [busy, setBusy] = useState<CommandStream | "all">();
	const [failed, setFailed] = useState<{ readonly error: unknown }>();
	const [tries, setTries] = useState(0);
	/** An earlier page of a running one is being read, so it isn't followed until its last is come back to. */
	const [looking, setLooking] = useState(false);
	const latest = useRef({ command, onEnded, pages });
	latest.current = { command, onEnded, pages };
	const running = command.state === "running";
	const whole = !running && !command.outputCut && stops === 0;
	const printed = running && live ? undefined : `${command.stdout}\n${command.stderr}`;
	const read = useCallback(
		(signal: AbortSignal) => (stream: CommandStream, range: OutputRange) =>
			source.read(sandboxId, command.id, stream, range, signal),
		[source, sandboxId, command.id],
	);

	// biome-ignore lint/correctness/useExhaustiveDependencies: `tries` is Try again, `printed` that there is more, and `stops` that it has ended here.
	useEffect(() => {
		if (whole || looking || !onScreen) return;
		const letGo = new AbortController();
		const { signal } = letGo;
		setFailed(undefined);
		const work = async () => {
			if (running && live) {
				const ended = await followOutput(source, sandboxId, command.id, setPages, signal);
				if (ended === undefined) return;
				// Kept here too, for as long as what is missing can't be read.
				setPages(ended.pages);
				const { stdout, stderr } = ended.pages;
				latest.current.onEnded({
					...latest.current.command,
					...ended.end,
					stdout: stdout?.text ?? "",
					stderr: stderr?.text ?? "",
					// What is missing is read then, as any ended command's is, and said if it can't be.
					outputCut: !ended.whole,
				});
				return;
			}
			setBusy("all");
			const [stdout, stderr] = await Promise.all(STREAMS.map((stream) => lastPage(read(signal), stream)));
			if (!signal.aborted) setPages({ ...(stdout && { stdout }), ...(stderr && { stderr }) });
		};
		work()
			.catch((error: unknown) => {
				if (!signal.aborted) setFailed({ error });
			})
			.finally(() => {
				if (!signal.aborted) setBusy(undefined);
			});
		return () => letGo.abort();
	}, [source, sandboxId, command.id, running, live, looking, whole, onScreen, printed, read, tries, stops]);

	/** Lets go of the earlier or later page being read: as the next is asked for, and as this closes. */
	const turning = useRef<AbortController>(undefined);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `read` is whose output it is.
	useEffect(() => () => turning.current?.abort(), [read]);

	const turn = async (stream: CommandStream, next: (reader: ReturnType<typeof read>) => Promise<OutputPage>) => {
		turning.current?.abort();
		const letGo = new AbortController();
		turning.current = letGo;
		setBusy(stream);
		setFailed(undefined);
		if (running) setLooking(true);
		try {
			const page = await next(read(letGo.signal));
			if (letGo.signal.aborted) return;
			const held = { ...latest.current.pages, [stream]: page };
			setPages(held);
			// Followed again once neither stream is at an earlier page.
			if (STREAMS.every((each) => held[each] === undefined || isLast(held[each]))) setLooking(false);
		} catch (error) {
			if (!letGo.signal.aborted) setFailed({ error });
		} finally {
			if (turning.current === letGo) setBusy(undefined);
		}
	};

	// What the list had until its pages are read.
	const shown = STREAMS.map((stream) => {
		const page = whole ? undefined : pages[stream];
		return { stream, page, text: page?.text ?? command[stream] };
	}).filter(({ text, page }) => text !== "" || (page?.size ?? 0) > 0);

	return (
		<div className="flex min-w-0 flex-col gap-2">
			{shown.length === 0 ? (
				<p className="m-0 text-sm text-muted">{running ? "No output yet." : "No output."}</p>
			) : (
				shown.map(({ stream, page, text }) => (
					<div key={stream} className="flex min-w-0 flex-col gap-1">
						{shown.length > 1 ? <span className="label-caps text-muted">{stream}</span> : null}
						<OutputWell label={stream} text={text} />
						{page === undefined || (page.from === 0 && isLast(page)) ? null : (
							<div className="flex flex-wrap items-center gap-2 text-sm text-muted">
								<Button
									size="sm"
									variant="ghost"
									disabled={page.from === 0 || busy !== undefined}
									onClick={() => void turn(stream, (reader) => pageBefore(reader, stream, page.from))}
								>
									Earlier
								</Button>
								<Button
									size="sm"
									variant="ghost"
									disabled={isLast(page) || busy !== undefined}
									onClick={() => void turn(stream, (reader) => pageAfter(reader, stream, page.to))}
								>
									Later
								</Button>
								<span className="tabular-nums">
									{bytesText(page.from)} to {bytesText(page.to)} of {bytesText(page.size)}
								</span>
							</div>
						)}
					</div>
				))
			)}
			{busy === "all" ? (
				<p role="status" className="m-0 text-sm text-muted">
					Reading the rest…
				</p>
			) : null}
			{shown.some(({ page }) => page?.truncated === true) ? (
				<p className="m-0 text-sm text-muted">It printed more than Kantel keeps.</p>
			) : null}
			{failed === undefined ? null : (
				<div className="flex flex-wrap items-center gap-2">
					<span role="alert" className="text-sm text-status-error">
						{messageOf(failed.error, "Kantel couldn't read the rest.")}
					</span>
					<Button
						size="sm"
						onClick={() => {
							setLooking(false);
							setTries((count) => count + 1);
						}}
					>
						Try again
					</Button>
				</div>
			)}
		</div>
	);
}

/** Text that scrolls in a box of its own, from its end, and stays at the end as more comes unless it was scrolled away. */
function OutputWell({ label, text }: { label: string; text: string }) {
	const box = useRef<HTMLElement>(null);
	const atEnd = useRef(true);
	// biome-ignore lint/correctness/useExhaustiveDependencies: its text is what makes it longer.
	useLayoutEffect(() => {
		const element = box.current;
		if (element !== null && atEnd.current) element.scrollTop = element.scrollHeight;
	}, [text]);
	return (
		<div className="flex min-w-0 items-start gap-2 rounded-panel border border-border bg-code-surface">
			<section
				ref={box}
				className="kt-focusable max-h-96 min-w-0 flex-1 overflow-auto px-3 py-2"
				aria-label={label}
				// biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls, and nothing in it takes focus.
				tabIndex={0}
				onScroll={(event) => {
					const { scrollTop, scrollHeight, clientHeight } = event.currentTarget;
					atEnd.current = scrollHeight - scrollTop - clientHeight < 8;
				}}
			>
				<pre className="kt-selectable m-0 font-mono text-code leading-normal wrap-break-word whitespace-pre-wrap text-fg">
					{text}
				</pre>
			</section>
			<span className="flex-none py-1 pr-1">
				<CopyButton text={text} size="xs" variant="ghost" />
			</span>
		</div>
	);
}
