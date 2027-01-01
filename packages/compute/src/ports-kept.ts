/**
 * What becomes of a sandbox's exposed ports as it goes through its life: kept, listed on its record and served at the
 * same URL and token once it runs, unless the machine they were exposed on went without Kantel asking, or for good. What
 * becomes of its memory, and its programs with it, turns on what its host did, and is each step's own to say
 * (`stop-outcomes.ts`, `move-outcomes.ts`, `boot-outcomes.ts`).
 */
import type { StoredSandbox } from "./store.ts";

const ENDS_PORTS = {
	stop: false,
	pause: false,
	start: false,
	resume: false,
	recover: false,
	"restart on the latest base": false,
	move: false,
	exit: true,
	"host revoked": true,
	"host lost": true,
	"made again elsewhere": true,
	// Its own are exposed again on the microVM, where whoever upgraded it may, each private one with a new token.
	upgrade: true,
	delete: true,
};

export type LifecycleAction = keyof typeof ENDS_PORTS;

/** What `action` changes of a sandbox's ports on its record: none left where it ends them, else nothing. */
export const portsAfter = (action: LifecycleAction): Partial<Pick<StoredSandbox, "ports">> =>
	ENDS_PORTS[action] ? { ports: [] } : {};
