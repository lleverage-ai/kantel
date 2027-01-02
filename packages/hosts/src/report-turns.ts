/**
 * Whose turn it is to be taken, of what hosts said of each sandbox: one report at a time, the oldest first. Two taken
 * beside each other would leave what the slower of them wrote, which may be the older.
 *
 * One of these serves every connection of every host here, so what an earlier connection said, still being written, is
 * waited for too. A sandbox's turns hold up no other sandbox's.
 */

/** Where a report stands in the order its host said things: by its connection, and there its hello before its events. */
export interface SaidIn {
	/** Of two connections, the later has the higher number (`ReportTurns.connection`). */
	readonly connection: number;
	readonly by: "hello" | "event";
}

const isAfter = (one: SaidIn, other: SaidIn): boolean =>
	one.connection === other.connection ? one.by === "event" && other.by === "hello" : one.connection > other.connection;

/** A report that waits for its turn. */
export interface ReportTurn {
	/**
	 * It waits before all that was said after it, and behind all else. A hello's reports are made only once it has been
	 * gone through, by when events that came after it may be waiting already.
	 */
	readonly saidIn: SaidIn;
	/** Whether it may be taken yet. One that may not holds up none behind it. */
	ready(): boolean;
	/** Takes it. Never rejects: the next turn begins once it settles. */
	take(): Promise<void>;
	/** Called in place of `take` once it is dropped. */
	dropped(): void;
}

export interface ReportTurns {
	/** Numbers a connection, as it is made. */
	connection(): number;
	/** Adds a turn of `key` in its place among those waiting, and begins it at once where nothing is before it. */
	add(key: string, turn: ReportTurn): void;
	/** Drops those of `key` still waiting that `which` picks. */
	drop(key: string, which: (turn: ReportTurn) => boolean): void;
	/** Looks again at `key`, one of whose turns is `ready` now. */
	look(key: string): void;
}

export function createReportTurns(): ReportTurns {
	/** The sandboxes with a report being taken or waiting, and no others. */
	const sandboxes = new Map<string, { taking: boolean; waiting: ReportTurn[] }>();
	let connections = 0;

	const look = (key: string): void => {
		const sandbox = sandboxes.get(key);
		if (sandbox === undefined || sandbox.taking) return;
		const turn = sandbox.waiting.find((each) => each.ready());
		if (turn === undefined) {
			if (sandbox.waiting.length === 0) sandboxes.delete(key);
			return;
		}
		sandbox.waiting = sandbox.waiting.filter((each) => each !== turn);
		sandbox.taking = true;
		void turn.take().finally(() => {
			sandbox.taking = false;
			look(key);
		});
	};

	return {
		look,
		connection() {
			connections += 1;
			return connections;
		},
		add(key, turn) {
			const sandbox = sandboxes.get(key) ?? { taking: false, waiting: [] };
			sandboxes.set(key, sandbox);
			const later = sandbox.waiting.findIndex((each) => isAfter(each.saidIn, turn.saidIn));
			sandbox.waiting.splice(later === -1 ? sandbox.waiting.length : later, 0, turn);
			look(key);
		},
		drop(key, which) {
			const sandbox = sandboxes.get(key);
			if (sandbox === undefined) return;
			const dropped = sandbox.waiting.filter(which);
			sandbox.waiting = sandbox.waiting.filter((each) => !dropped.includes(each));
			for (const turn of dropped) turn.dropped();
		},
	};
}
